using Lighthouse.Api.Services;
using Microsoft.Extensions.DependencyInjection;

namespace Lighthouse.Api
{
    public static class Startup
    {
        public static void ConfigureServices(IServiceCollection services)
        {
            services.AddScoped<IChartService, ChartService>();
        }
    }
}
