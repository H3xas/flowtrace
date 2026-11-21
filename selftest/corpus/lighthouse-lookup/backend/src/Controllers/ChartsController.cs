using System.Threading.Tasks;
using Lighthouse.Api.Handlers;
using Lighthouse.Api.Models;
using Microsoft.AspNetCore.Mvc;

namespace Lighthouse.Api.Controllers
{
    [ApiController]
    [Route("lookup/v1/charts")]
    public class ChartsController : ControllerBase
    {
        private readonly IRequestHandler<ChartQuery, ChartResult> _handler;

        public ChartsController(IRequestHandler<ChartQuery, ChartResult> handler)
        {
            _handler = handler;
        }

        [HttpGet]
        public async Task<IActionResult> Find([FromQuery] ChartQuery query)
        {
            var result = await _handler.HandleAsync(query);
            return Ok(result);
        }
    }
}
